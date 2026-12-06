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
