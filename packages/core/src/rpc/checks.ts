import { createHash } from 'node:crypto';

/**
 * Fingerprint of the check commands the user was shown. `implement.run` and `implement.check`
 * refuse to run when the commands resolved now differ (a profile refresh or a setting changed them
 * meanwhile), so openCODE only ever runs commands the user saw.
 */
export function checksHash(commands: readonly { kind: string; command: string }[]): string {
  const canonical = JSON.stringify(commands.map((c) => [c.kind, c.command]));
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * The kinds of the checks that failed in a re-check's results. A setup step there never counts:
 * one the user set stops the re-check before it starts, so a failed one came from the profile, and
 * the checks ran without it (a warning, not a failed check).
 */
export function failedCheckKinds(results: readonly { kind: string; exitCode: number | null }[]): string[] {
  return results.filter((c) => c.kind !== 'setup' && c.exitCode !== 0).map((c) => c.kind);
}
