import { z } from 'zod';
import { GitHubDataError } from './types.js';

/** Where openCODE is released (ADR 0012). */
export const RELEASE_REPO = 'kanavgoyal898/openCODE';

const LatestRelease = z.object({ tag_name: z.string().regex(/^v\d+\.\d+\.\d+$/) });

/** `-1`, `0` or `1` as `a` is older than, the same as or newer than `b` (`X.Y.Z`, optional `v`). */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.replace(/^v/, '').split('-')[0]!.split('.').map(Number);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

/** The installable package of one release. */
export const releasePackageUrl = (version: string) =>
  `https://github.com/${RELEASE_REPO}/releases/download/v${version}/opencode-${version}.tgz`;

/**
 * The version of the latest GitHub Release (`3.6.0`). Unauthenticated: one request, well within
 * GitHub's anonymous limit, and no token leaves the machine.
 */
export async function fetchLatestVersion(fetchFn: typeof fetch = fetch): Promise<string> {
  const res = await fetchFn(`https://api.github.com/repos/${RELEASE_REPO}/releases/latest`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'opencode-cli' },
  });
  if (!res.ok) throw new GitHubDataError(`GitHub answered ${res.status} for the latest release`);
  const r = LatestRelease.safeParse(await res.json());
  if (!r.success) throw new GitHubDataError('Unexpected GitHub response for the latest release');
  return r.data.tag_name.slice(1);
}
