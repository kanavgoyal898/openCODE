/** Package version, kept in sync by release-please. */
export const VERSION = '0.0.0'; // x-release-please-version

export * from './paths.js';
export * from './config.js';
export * as schema from './db/schema.js';
export { openDb, MIGRATIONS_DIR, type Db, type DbHandle } from './db/client.js';

/** Parse an `owner/repo#123` reference. Returns null when the input is malformed. */
export function parseRef(ref: string): { owner: string; repo: string; number?: number } | null {
  const m = /^([\w.-]+)\/([\w.-]+)(?:#(\d+))?$/.exec(ref.trim());
  if (!m) return null;
  const [, owner, repo, num] = m;
  if (!owner || !repo) return null;
  return num ? { owner, repo, number: Number(num) } : { owner, repo };
}
