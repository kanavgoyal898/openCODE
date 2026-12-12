import type { BudgetReservation } from '../budget.js';
import type { Db } from '../db/client.js';
import {
  ANALYSIS_SYSTEM_PROMPT,
  buildProfilePrompt,
  buildProfileRefreshPrompt,
  ProfileOutputSchema,
  renderProfileMd,
} from '../claude/profile-prompt.js';
import { ClaudeRunError, runClaude } from '../claude/runner.js';
import type { RepoMirror } from '../repos/mirror.js';
import { recordEvent } from '../store/events.js';
import { getProfile, saveGeneratedProfile, type RepoProfile } from '../store/profiles.js';

/** Files whose change means the profile's facts (commands, structure, rules) may be stale. */
const KEY_FILE_PATTERNS: RegExp[] = [
  /^(package\.json|pnpm-workspace\.yaml|lerna\.json|nx\.json|turbo\.json)$/,
  /(^|\/)(pyproject\.toml|setup\.py|setup\.cfg|requirements[^/]*\.txt|Cargo\.toml|go\.mod|pom\.xml|build\.gradle(\.kts)?|Gemfile|composer\.json|Makefile|CMakeLists\.txt|Dockerfile)$/,
  /^(CONTRIBUTING|README|AGENTS|CLAUDE|CODEOWNERS)(\.[a-z]+)?$/i,
  /^\.github\/(CONTRIBUTING|CODEOWNERS|pull_request_template|workflows\/)/i,
  /^docs\/(ARCHITECTURE|CONTRIBUTING)/i,
];

export interface ProfilePolicy {
  /** Refresh after this many commits even if no key file changed. */
  maxCommitsBehind: number;
}
export const DEFAULT_PROFILE_POLICY: ProfilePolicy = { maxCommitsBehind: 200 };

export type ProfileDecision =
  | { action: 'build'; reason: string }
  | { action: 'refresh'; reason: string }
  | { action: 'skip'; reason: string }
  | { action: 'conflict'; reason: string };

/** Top-level entries added or removed (structure changed) count as key changes too. */
function topLevelChanged(changed: string[]): boolean {
  return changed.some((f) => !f.includes('/') && !/\.(md|txt)$/i.test(f) && !f.startsWith('.'));
}

/** Pure decision: should we spend credits on this profile now? */
export function decideProfileAction(input: {
  existing: Pick<RepoProfile, 'commitSha' | 'userEdited'> | undefined;
  headSha: string;
  /** null when the old commit is unknown to the mirror (e.g. force-push): forces a rebuild. */
  changedFiles: string[] | null;
  commitsBehind: number | null;
  force?: boolean;
  policy?: ProfilePolicy;
}): ProfileDecision {
  const policy = input.policy ?? DEFAULT_PROFILE_POLICY;
  const { existing } = input;
  if (!existing) return { action: 'build', reason: 'no profile yet' };
  if (input.force) return { action: 'build', reason: 'forced rebuild' };
  if (existing.commitSha === input.headSha) return { action: 'skip', reason: 'up to date' };

  let needs: string | null = null;
  if (input.changedFiles === null) needs = 'previous commit not found (history rewritten)';
  else {
    const key = input.changedFiles.find((f) => KEY_FILE_PATTERNS.some((re) => re.test(f)));
    if (key) needs = `key file changed: ${key}`;
    else if (topLevelChanged(input.changedFiles)) needs = 'top-level structure changed';
    else if ((input.commitsBehind ?? 0) > policy.maxCommitsBehind) {
      needs = `${input.commitsBehind} commits behind (> ${policy.maxCommitsBehind})`;
    }
  }
  if (!needs) return { action: 'skip', reason: 'no significant changes' };
  if (existing.userEdited) return { action: 'conflict', reason: `${needs}; profile was edited by you` };
  return input.changedFiles === null
    ? { action: 'build', reason: needs }
    : { action: 'refresh', reason: needs };
}

export interface EnsureProfileOptions {
  db: Db;
  mirror: RepoMirror;
  repoId: number;
  model: string;
  /**
   * Reserves the run's budget (`reserveBudget`); called only once a build or refresh is needed,
   * so an up-to-date profile never fails on a spent budget. Released after the cost is recorded.
   * Without it the run has no cap.
   */
  reserve?: () => Pick<BudgetReservation, 'nextRunCapUsd' | 'release'>;
  force?: boolean;
  policy?: ProfilePolicy;
  /** Injected for tests. */
  runner?: typeof runClaude;
}

export interface EnsureProfileResult {
  decision: ProfileDecision;
  profile: RepoProfile | undefined;
  costUsd: number;
}

/**
 * Make sure the repo has an up-to-date profile, spending Claude credits only when needed:
 * full build the first time, an incremental refresh when key files changed, otherwise nothing.
 */
export async function ensureProfile(o: EnsureProfileOptions): Promise<EnsureProfileResult> {
  const runner = o.runner ?? runClaude;
  const { owner, name } = o.mirror.ref;
  const defaultBranch = await o.mirror.sync();
  const headSha = await o.mirror.resolve(defaultBranch);
  const existing = getProfile(o.db, o.repoId);

  let changedFiles: string[] | null = null;
  let commitsBehind: number | null = null;
  if (existing && existing.commitSha !== headSha) {
    try {
      changedFiles = await o.mirror.changedFiles(existing.commitSha, headSha);
      commitsBehind = await o.mirror.commitCount(existing.commitSha, headSha);
    } catch {
      changedFiles = null; // old commit gone
    }
  }

  const decision = decideProfileAction({
    existing,
    headSha,
    changedFiles,
    commitsBehind,
    force: o.force,
    policy: o.policy,
  });
  if (decision.action === 'skip' || decision.action === 'conflict') {
    return { decision, profile: existing, costUsd: 0 };
  }

  const reservation = o.reserve?.();
  try {
    const cwd = await o.mirror.worktree('analysis', headSha);
    const prompt =
      decision.action === 'refresh' && existing && changedFiles
        ? buildProfileRefreshPrompt({
            owner,
            name,
            fromSha: existing.commitSha,
            toSha: headSha,
            previousProfileMd: existing.profileMd,
            diffStat: await o.mirror.diffStat(existing.commitSha, headSha),
            changedFiles,
          })
        : buildProfilePrompt({ owner, name, defaultBranch });

    let result;
    try {
      result = await runner({
        prompt,
        cwd,
        model: o.model,
        schema: ProfileOutputSchema,
        appendSystemPrompt: ANALYSIS_SYSTEM_PROMPT,
        maxBudgetUsd: reservation?.nextRunCapUsd,
      });
    } catch (err) {
      if (err instanceof ClaudeRunError) {
        recordEvent(o.db, {
          type: 'claude.run_failed',
          repoId: o.repoId,
          costUsd: err.costUsd,
          detail: { stage: 'profile', action: decision.action, subtype: err.subtype, model: o.model },
        });
      }
      throw err;
    }

    let profile: ReturnType<typeof saveGeneratedProfile>;
    try {
      profile = saveGeneratedProfile(
        o.db,
        {
          repoId: o.repoId,
          commitSha: headSha,
          profileMd: renderProfileMd(result.data!, { owner, name, commitSha: headSha }),
          commands: result.data!.commands,
          claudeSessionId: result.sessionId,
          model: o.model,
          costUsd: result.costUsd,
        },
        { force: o.force },
      );
    } catch (err) {
      // Claude was paid even if its profile isn't kept (e.g. the user edited it meanwhile).
      recordEvent(o.db, {
        type: 'claude.run',
        repoId: o.repoId,
        costUsd: result.costUsd,
        detail: { stage: 'profile', action: decision.action, model: o.model, saved: false },
      });
      throw err;
    }
    recordEvent(o.db, {
      type: decision.action === 'refresh' ? 'profile.refreshed' : 'profile.built',
      repoId: o.repoId,
      costUsd: result.costUsd,
      detail: {
        model: o.model,
        reason: decision.reason,
        commitSha: headSha,
        sessionId: result.sessionId,
        turns: result.numTurns,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
      },
    });
    return { decision, profile, costUsd: result.costUsd };
  } finally {
    reservation?.release();
  }
}
