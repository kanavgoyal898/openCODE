import { mkdtempSync, rmSync } from 'node:fs';
import { assertSandboxReady, prepareSandbox, type RunSandbox } from '../sandbox/run.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reserveBudget } from '../budget.js';
import {
  buildReproducePrompt,
  renderReproduceMd,
  REPRODUCE_PROMPT_VERSION,
  REPRODUCE_SYSTEM_PROMPT,
  ReproduceOutputSchema,
  ReproduceRecordSchema,
  reproductionVerdict,
  type ReproduceOutput,
  type ReproduceRecord,
} from '../claude/reproduce-prompt.js';
import { normalizeInstructions } from '../claude/instructions.js';
import { ClaudeRunError, implementRunEnv, runClaude } from '../claude/runner.js';
import { findCachedAnalysis, latestAnalysisOf, saveAnalysis, type Analysis } from '../store/analyses.js';
import { recordEvent } from '../store/events.js';
import { getItem, type Item } from '../store/items.js';
import { keepSuggestions, listNotes, type Note } from '../store/notes.js';
import { getProfile } from '../store/profiles.js';
import { getRepo } from '../store/repos.js';
import { sha256 } from '../util/hash.js';
import { modelFor, reportProgress, type AnalysisDeps, type RunInstructions } from './analyze.js';
import {
  assertChecksConfirmed,
  CHECK_TIMEOUT_MS,
  resolveCheckCommands,
  resolveSetupCommand,
  runSetup,
  tail,
  writesKeptOut,
  scanExcludedOf,
  changedFiles,
} from './checks.js';

/** The reproduction can't run (no plan, a PR, a closed issue, …); the message says what to do. */
export class ReproduceError extends Error {
  override name = 'ReproduceError';
}

/** Characters of the reproduction's diff kept with the record. */
const DIFF_LIMIT = 30_000;

export interface ReproduceResult {
  analysis: Analysis;
  record: ReproduceRecord;
  /** True when the same plan was already reproduced against the same code (no Claude call). */
  cached: boolean;
  costUsd: number;
  /** Notes Claude suggested in this run, waiting for the user (none from the cache). */
  suggestions?: Note[];
  /** A cached reproduction that is not the latest readable one: that one's id (ADR 0017). */
  supersededBy?: number;
}

/** The newest reproduction this version can read (one written by a newer openCODE is skipped). */
function latestReadableReproduction(db: AnalysisDeps['db'], itemId: number): Analysis | undefined {
  for (
    let a = latestAnalysisOf(db, itemId, ['reproduce']);
    a;
    a = latestAnalysisOf(db, itemId, ['reproduce'], a.id)
  )
    if (ReproduceRecordSchema.safeParse(a.output).success) return a;
  return undefined;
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
  opts: {
    tier?: 'plan' | 'deep';
    force?: boolean;
    /** `checksHash` of the setup step the user confirmed; the run is refused if it changed. */
    checksHash?: string;
  } & RunInstructions = {},
): Promise<ReproduceResult> {
  const { db } = deps;
  const instructions = normalizeInstructions(opts.instructions);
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
  const activeNotes = listNotes(db, { repoId: repo.id, itemId: item.id });
  const notes = activeNotes.map((n) => n.body);
  const memory = { profileRevision: profile?.revision ?? null, noteIds: activeNotes.map((n) => n.id) };
  const testCommand =
    resolveCheckCommands(repo.settings, profile?.commands).find((c) => c.kind === 'test')?.command ?? null;
  const setup = resolveSetupCommand(repo.settings, profile?.commands);
  assertChecksConfirmed(repo, setup ? [setup] : [], opts.checksHash);
  const inputHash = sha256(
    JSON.stringify({
      v: REPRODUCE_PROMPT_VERSION,
      plan: sha256(plan.outputMd),
      base: baseSha,
      model,
      notes,
      profile: profile ? [profile.commitSha, profile.revision] : null,
      testCommand,
      // Only when there is one, so reproductions of repos without setup keep their cache.
      ...(setup ? { setup: setup.command } : {}),
      ...(instructions ? { instructions } : {}),
    }),
  );
  if (!opts.force) {
    const hit = findCachedAnalysis(db, item.id, 'reproduce', inputHash);
    const parsed = hit && ReproduceRecordSchema.safeParse(hit.output);
    if (hit && parsed?.success) {
      // Plans and implement use the latest readable reproduction: say when that is another one.
      const current = latestReadableReproduction(db, item.id);
      return {
        analysis: hit,
        record: parsed.data,
        cached: true,
        costUsd: 0,
        ...(current && current.id !== hit.id ? { supersededBy: current.id } : {}),
      };
    }
  }

  // Before any spend: a machine that can't sandbox is refused, with the fix (ADR 0014).
  const sandboxed = await assertSandboxReady(deps);
  const reservation = reserveBudget(db, deps.ledger, {
    dailyUsd: deps.config.budget.dailyUsd,
    perRunUsd: deps.config.budget.perRunUsd,
  });
  const label = worktreeLabel(item);
  // Inside the try, so a failure making it still releases the reservation.
  let ghConfig: string | undefined;
  let sandbox: RunSandbox | undefined;
  try {
    ghConfig = mkdtempSync(join(tmpdir(), 'opencode-nogh-'));
    const worktree = await mirror.worktree(label, baseSha);
    sandbox = prepareSandbox(deps, sandboxed, { worktree, repoRoot: mirror.root });
    const env = { ...implementRunEnv(process.env, ghConfig), ...sandbox.env };
    const exec = sandbox.exec;
    // Setup first, in the same sandbox; a failure stops before any Claude spend.
    if (setup) reportProgress(deps, 'installing dependencies');
    const setupResult = setup
      ? await runSetup(
          mirror,
          worktree,
          setup,
          { exec, env, ...sandbox.setupDirs },
          (m) => new ReproduceError(m),
        )
      : null;
    // What Claude changes under the excluded paths through Bash: scanned around its turn only,
    // before openCODE runs the reproduction's command.
    const beforeRun = await scanExcludedOf(mirror, worktree);
    let result;
    reportProgress(deps, 'Claude is working');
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
          instructions,
        }),
        cwd: worktree,
        model,
        schema: ReproduceOutputSchema,
        appendSystemPrompt: REPRODUCE_SYSTEM_PROMPT,
        maxBudgetUsd: reservation.nextRunCapUsd,
        mode: 'implement', // edit tools and Bash, in the worktree, without credentials
        sandbox: sandbox.policy,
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
    const afterRun = beforeRun && (await scanExcludedOf(mirror, worktree));
    const bashWrites = afterRun ? changedFiles(beforeRun!, afterRun).map((p) => join(worktree, p)) : [];
    reservation.release(); // the spend is counted; the command below can take a while
    const output = result.data as ReproduceOutput;

    // Keep the test as a diff, taken before our own run so build output and caches it may write
    // don't crowd it out. The worktree itself is removed below.
    await mirror.commitAll(worktree, `Reproduce ${ref}`, { base: baseSha });
    const fullDiff = await mirror.worktreeDiff(worktree, baseSha);
    const diff =
      fullDiff.length > DIFF_LIMIT
        ? `${fullDiff.slice(0, DIFF_LIMIT)}\n… (cut at ${DIFF_LIMIT} characters)`
        : fullDiff;

    // Check Claude's claim ourselves: the same credential-free environment and sandbox, the real exit code,
    // and whether the output really shows the failure Claude named.
    let run: ReproduceRecord['run'] = null;
    let verdict = reproductionVerdict(output, null);
    if (output.command?.trim()) {
      reportProgress(deps, 'running the reproduction');
      const started = Date.now();
      const r = await Promise.resolve()
        .then(() => exec(output.command!, { cwd: worktree, env, timeoutMs: CHECK_TIMEOUT_MS }))
        .catch((err: unknown) => {
          // Stopped by the user (its cost is recorded above): no verdict, and nothing to cache.
          if (err instanceof ClaudeRunError && err.subtype === 'cancelled') throw err;
          return {
            exitCode: null,
            timedOut: false,
            output: `Could not run the command: ${err instanceof Error ? err.message : String(err)}`,
          };
        });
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

    const record: ReproduceRecord = {
      ...output,
      verdict,
      baseSha,
      run,
      diff,
      memory,
      ...(setupResult ? { setup: setupResult } : {}),
      ...(instructions ? { instructions } : {}),
      uncommittedWrites: writesKeptOut(worktree, mirror.excludedPaths(worktree), [
        ...(result.filesWritten ?? []),
        ...bashWrites,
      ]),
      writesUnchecked: !afterRun,
    };
    const analysis = saveAnalysis(db, {
      itemId: item.id,
      stage: 'reproduce',
      inputHash,
      model,
      output: record,
      outputMd: renderReproduceMd({
        verdict,
        output,
        run,
        setup: setupResult,
        uncommittedWrites: record.uncommittedWrites,
        writesUnchecked: record.writesUnchecked,
      }),
      claudeSessionId: result.sessionId,
      costUsd: result.costUsd,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
    });
    const suggestions = keepSuggestions(
      db,
      { repoId: repo.id, itemId: item.id, analysisId: analysis.id },
      output,
    );
    return { analysis, record, cached: false, costUsd: result.costUsd, suggestions };
  } finally {
    reservation.release();
    if (ghConfig) rmSync(ghConfig, { recursive: true, force: true });
    sandbox?.cleanup();
    // Always: a reproduction leaves nothing behind on disk but its record.
    await mirror.removeWorktree(label).catch(() => {});
  }
}
