import { VERSION_STRING } from './version.js';

/** Package version, kept in sync by release-please (see version.ts). */
export const VERSION = VERSION_STRING;

export * from './paths.js';
export * from './config.js';
export * as schema from './db/schema.js';
export * from './util/hash.js';
export * from './github/client.js';
export * from './github/types.js';
export * from './github/filters.js';
export * from './github/poller.js';
export * from './util/exec.js';
export * from './repos/mirror.js';
export * from './claude/runner.js';
export * from './sandbox/detect.js';
export * from './sandbox/policy.js';
export * from './sandbox/run.js';
export { isOwnRestoreCommand, restoreCommand } from './sandbox/restore-script.js';
export * from './claude/limits.js';
export * from './claude/profile-prompt.js';
export * from './claude/analysis-prompts.js';
export * from './claude/instructions.js';
export * from './cache.js';
export * from './budget.js';
export * from './github/thread.js';
export * from './github/repo-details.js';
export * from './github/links.js';
export * from './github/release.js';
export * from './github/actions.js';
export * from './store/errors.js';
export * from './store/repos.js';
export * from './store/items.js';
export * from './store/analyses.js';
export * from './store/drafts.js';
export * from './store/notes.js';
export * from './store/events.js';
export * from './store/transfer.js';
export * from './store/profiles.js';
export * from './pipeline/profile.js';
export * from './pipeline/analyze.js';
export * from './pipeline/implement.js';
export * from './pipeline/checks.js';
export * from './pipeline/self-review.js';
export * from './pipeline/reproduce.js';
export * from './claude/reproduce-prompt.js';
export * from './claude/review-prompt.js';
export * from './pipeline/open-pr.js';
export * from './claude/implement-prompt.js';
export { openDb, MIGRATIONS_DIR, type Db, type DbHandle } from './db/client.js';

/** Parse an `owner/repo#123` reference. Returns null when the input is malformed. */
export function parseRef(ref: string): { owner: string; repo: string; number?: number } | null {
  const m = /^([\w.-]+)\/([\w.-]+)(?:#(\d+))?$/.exec(ref.trim());
  if (!m) return null;
  const [, owner, repo, num] = m;
  if (!owner || !repo) return null;
  return num ? { owner, repo, number: Number(num) } : { owner, repo };
}
